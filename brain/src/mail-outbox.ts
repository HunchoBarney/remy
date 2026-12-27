import { Refusal } from "./calendar.ts";
import { type MailCompose, type MailOut, SEND_HOLD_MAX_MS, SEND_HOLD_MS } from "./mail-contract.ts";
import { FRAME_BYTES, jsonBytes } from "./mail-read.ts";
import type { Sql } from "./memory.ts";
import { type SavedReply, unchanged } from "./saved-replies.ts";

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
const NO_ANSWER = "Gmail didn't say whether it sent";

export interface MailCourier {
  /** Sends it, once. */
  deliver(mail: MailCompose): Promise<string | undefined>;
  /** Looks for it in Gmail's Sent mail. With `asked`, a copy from before the last email he had by then was another reply. */
  sent(mail: MailCompose, since: number, asked?: number): Promise<{ thread?: string } | undefined>;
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

/**
 * Messages he pressed Send on, from then until Gmail has them. Each is stored before anything else happens, so a
 * restart never loses one, and marked before its one call to Gmail, so nothing ever sends one twice on its own.
 */
export class MailOutbox {
  private readonly working = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Conversations Home is sending a reply in, until Gmail answers. */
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
      key: String(row.key), account: String(row.account), state: String(row.state) as State, at: Number(row.at),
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
  items(): MailOut[] {
    const items = this.whole();
    let left = FRAME_BYTES - jsonBytes(items.map(({ compose: _, ...item }) => item));
    return items.map(({ compose, ...item }) => {
      if (!compose) return item;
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
      && (row.state !== "sent" || row.at > Math.max(asked, this.now() - JUST_SENT_MS)) ? [row.state] : []);
    return states.find((state) => state !== "sent") ?? states[0];
  }

  /** Home is sending a reply in this conversation, saved as `draft` if he wrote it in Mail, so nothing else can until it's settled. Call the answer then, with whether Gmail refused it, or didn't say. */
  sendingFromHome(account: string, thread: string, person: string, text: string, draft?: string, used?: SavedReply, at = this.now()): (refused: boolean, unsure?: boolean) => void {
    const key = `${account}:${thread}`;
    this.fromHome.add(key);
    const id = crypto.randomUUID();
    this.sql.exec("INSERT INTO mail_from_home (id, account, thread, person, text, draft, at, unsure, version, revision) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)", id, account, thread, person.toLowerCase(), text, draft ?? null, at, used?.version ?? null, used?.revisions?.[0]?.id ?? null);
    return (refused, unsure = false) => {
      this.fromHome.delete(key);
      if (refused) this.sql.exec("DELETE FROM mail_from_home WHERE id = ?", id);
      else if (!unsure) this.sql.exec("UPDATE mail_from_home SET unsure = NULL WHERE id = ?", id);
    };
  }

  /** When Home first sent these words here without Gmail saying whether they went. Call `settle` once Gmail's Sent has told. */
  unsureFromHome(account: string, thread: string, person: string, text: string): { at: number; text: string; matches(reply: SavedReply): boolean; settle(went: boolean): void } | undefined {
    const rows = this.sql.exec("SELECT id, at, text, draft, version, revision FROM mail_from_home WHERE key IS NULL AND unsure = 1 AND account = ? AND thread = ? AND person = ? ORDER BY at", account, thread, person.toLowerCase()).toArray()
      .filter((row) => unchanged(row.text, text));
    const row = rows[0];
    return row && {
      at: Number(row.at), text: String(row.text),
      matches: (reply) => !!row.revision && row.revision === reply.revisions?.[0]?.id && row.version === reply.version && row.draft === (reply.draft ?? null),
      settle: (went) => { this.sql.exec(went ? "UPDATE mail_from_home SET unsure = NULL WHERE id = ?" : "DELETE FROM mail_from_home WHERE id = ?", String(row.id)); },
    };
  }

  /** Home sent what he had open in Mail as this message, so there's nothing left of it to send. */
  spend(key: string, account: string): void {
    if (!this.row(key)) this.sql.exec("INSERT INTO mail_outbox (key, account, state, at) VALUES (?, ?, 'gone', ?)", key, account, this.now());
  }

  /** Whether this message, or the reply from Home it may be again, is settled here when he presses Send. */
  knows(mail: MailCompose): boolean {
    return Boolean(this.row(mail.key) ?? this.homeSent(mail, this.now()));
  }

  /** The reply from Home a message he pressed Send on at `pressed` may be again: when it went, and by when an email it answers had come. That's when Home sent it for the same draft, or else when he first pressed this one. */
  private homeSent(mail: MailCompose, pressed: number) {
    if (!mail.thread || mail.forward || mail.to.length !== 1 || mail.cc?.length || mail.bcc?.length || mail.files?.length || mail.draft_files) return undefined;
    const row = this.sql.exec(`SELECT at, draft, asked, version, revision, unsure FROM mail_from_home
      WHERE account = ? AND thread = ? AND person = ? AND text = ? AND (key = ? OR (key IS NULL AND (at > ? OR unsure = 1)))
      ORDER BY key IS NULL, revision IS ? DESC, draft IS ? DESC, at LIMIT 1`, mail.account, mail.thread, mail.to[0].toLowerCase(), mail.text.trim(), mail.key, pressed - SHOWN_MS, mail.opened ?? null, mail.draft ?? null).toArray()[0];
    if (!row) return undefined;
    const at = Number(row.at);
    const revision = !!mail.opened && mail.opened === row.revision && mail.draft === row.draft;
    const approved = revision && mail.base === row.version;
    const retired = revision && mail.base === undefined && !row.unsure;
    const asked = row.asked != null ? Number(row.asked) : approved || retired ? at : pressed;
    return { at, asked, approved, version: row.version == null ? null : Number(row.version),
      revision: row.revision == null ? null : String(row.revision), draft: row.draft == null ? null : String(row.draft) };
  }

  /** Whether this one was never handed to Gmail, only looked for as a reply Home had sent. */
  private unchecked(key: string): boolean {
    return this.sql.exec("SELECT 1 FROM mail_from_home WHERE key = ?", key).toArray().length > 0;
  }

  /** Whether another message he pressed Send on will take this draft with it. */
  claims(account: string, draft: string, key: string): boolean {
    return this.rows().some((row) => row.account === account && row.key !== key && row.mail?.draft === draft && row.state !== "sent");
  }

  approved(account: string, draft: string, key?: string): boolean {
    return this.rows().some((row) => row.account === account && (row.state === "held" || row.state === "sending")
      && (row.key === key || row.mail?.draft === draft));
  }

  private whole(): MailOut[] {
    this.prune();
    return this.rows().flatMap(({ key, account, state, at, due, mail, thread, error }): MailOut[] => state === "gone" || !mail ? [] : [{
      key, account, state, to: mail.to, subject: mail.subject, at, ...(thread ?? mail.thread ? { thread: thread ?? mail.thread } : {}), ...(state === "held" && due ? { due } : {}),
      ...(error ? { error } : {}), ...(state === "held" || state === "failed" || state === "unsure" ? { compose: mail } : {}),
    }]);
  }

  private prune(): void {
    this.sql.exec("UPDATE mail_outbox SET state = 'gone', mail = NULL, thread = NULL WHERE state = 'sent' AND at < ?", this.now() - SHOWN_MS);
    this.sql.exec("DELETE FROM mail_outbox WHERE state = 'gone' AND at < ?", this.now() - REMEMBERED_MS);
    this.sql.exec("DELETE FROM mail_from_home WHERE (at < ? OR (at < ? AND unsure IS NULL)) AND (key IS NULL OR key NOT IN (SELECT key FROM mail_outbox WHERE state NOT IN ('sent', 'gone')))", this.now() - REMEMBERED_MS, this.now() - HOME_KEPT_MS);
  }

  /** Takes a message to send once Undo has passed. The same key again is the same message, unless he's trying one that failed again. */
  hold(mail: MailCompose, hold: unknown = SEND_HOLD_MS): void {
    const before = this.row(mail.key);
    if (before && before.state !== "failed" && before.state !== "unsure") return;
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
    const due = now + Math.min(SEND_HOLD_MAX_MS, Math.max(0, typeof hold === "number" && Number.isFinite(hold) ? hold : SEND_HOLD_MS));
    this.sql.exec("INSERT OR REPLACE INTO mail_outbox (key, account, state, at, due, tried, mail) VALUES (?, ?, 'held', ?, ?, ?, ?)",
      mail.key, mail.account, now, due, before?.state === "unsure" ? before.tried ?? (this.unchecked(mail.key) ? null : before.at) : null, JSON.stringify(mail));
    this.courier.changed();
    this.start(mail.key, due);
    this.courier.wake(due);
  }

  /** Sends one he already said yes to and waits for the outcome; undefined when its mailbox was removed meanwhile. The same key never sends twice, not even after an unclear answer: that takes a new yes. */
  async sendNow(mail: MailCompose): Promise<MailOut | undefined> {
    if (!this.row(mail.key)) this.hold(mail, 0);
    await this.run();
    while (this.working.has(mail.key)) await new Promise((resolve) => setTimeout(resolve, 100));
    return this.items().find((item) => item.key === mail.key);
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
    const state = this.row(key)?.state;
    if (state === "failed" || state === "unsure" || state === "sent") this.forget(key);
  }

  private forget(key: string, why?: string): void {
    this.sql.exec("UPDATE mail_outbox SET state = 'gone', mail = NULL, thread = NULL, error = ?, at = ? WHERE key = ?", why ?? null, this.now(), key);
    this.courier.changed();
  }

  /** A mailbox was removed: nothing goes out from it, and its words are deleted. */
  drop(account: string): void {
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
      if (row.state === "sending") return this.hands(row.key, () => this.settle(row.mail!, row.tried ?? row.at));
      if (row.state !== "held") return;
      // A timer can fire a millisecond early, and a restarted brain has none.
      if ((row.due ?? 0) > now) return this.start(row.key, row.due!);
      if (now - (row.due ?? 0) > LATE_MS) return this.set(row.key, "failed", "It wasn't sent in time");
      return this.hands(row.key, () => this.send(row.mail!, row.at, row.tried));
    }));
  }

  private async hands(key: string, work: () => Promise<void>): Promise<void> {
    this.working.add(key);
    try { await work(); } finally { this.working.delete(key); }
  }

  private async send(mail: MailCompose, pressed: number, tried?: number): Promise<void> {
    const home = tried === undefined ? this.homeSent(mail, pressed) : undefined;
    const earlier = tried ?? home?.at;
    if (earlier !== undefined) {
      const found = await this.courier.sent(mail, earlier, home?.asked).then((copy) => ({ copy }), () => undefined);
      if (this.row(mail.key)?.state !== "held") return;
      if (!found) {
        // Tried again, it's looked for as the same reply, however long after.
        if (home && !this.unchecked(mail.key)) this.sql.exec("INSERT INTO mail_from_home (id, account, thread, person, text, at, key, asked, draft, version, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", crypto.randomUUID(), mail.account, mail.thread!, mail.to[0].toLowerCase(), mail.text.trim(), home.at, mail.key, home.asked, home.draft, home.version, home.revision);
        return this.set(mail.key, "unsure", NO_ANSWER);
      }
      if (found.copy) {
        if (home && !home.approved) {
          if (mail.base !== undefined && mail.draft) return this.set(mail.key, "failed", "An earlier reply from Home went. Check the conversation before sending this draft.");
          return this.set(mail.key, "sent", undefined, found.copy.thread);
        }
        // Stopped before the rest is done, a restart only looks in Sent again.
        this.sql.exec("UPDATE mail_outbox SET state = 'sending', tried = ? WHERE key = ?", earlier, mail.key);
        return this.sent(mail, found.copy.thread);
      }
    }
    const started = this.now();
    this.sql.exec("UPDATE mail_outbox SET state = 'sending', tried = ? WHERE key = ?", started, mail.key);
    this.courier.changed();
    let thread: string | undefined;
    try {
      thread = await this.courier.deliver(mail);
    } catch (error) {
      return this.courier.unclear(error) ? this.settle(mail, started) : this.set(mail.key, "failed", this.courier.reason(error));
    }
    await this.sent(mail, thread);
  }

  /** Nobody confirmed it: look in Sent, twice, since Gmail can still be filing it. Only finding it proves it went. */
  private async settle(mail: MailCompose, since: number): Promise<void> {
    for (let i = 0; i < 2; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, this.recheckMs));
      const copy = await this.courier.sent(mail, since).catch(() => undefined);
      if (copy) return this.sent(mail, copy.thread);
    }
    this.set(mail.key, "unsure", NO_ANSWER);
  }

  private async sent(mail: MailCompose, thread?: string): Promise<void> {
    await this.courier.gone(mail);
    this.set(mail.key, "sent", undefined, thread);
  }

  private set(key: string, state: MailOut["state"], error?: string, thread?: string): void {
    const mail = state === "sent" ? this.row(key)?.mail : undefined;
    if (mail) this.sql.exec("UPDATE mail_outbox SET mail = ? WHERE key = ?", JSON.stringify({ key, account: mail.account, to: mail.to, subject: mail.subject, text: "", ...(mail.thread ? { thread: mail.thread } : {}) } satisfies MailCompose), key);
    this.sql.exec("UPDATE mail_outbox SET state = ?, error = ?, thread = COALESCE(?, thread), at = ?, due = NULL WHERE key = ? AND state != 'gone'", state, error ?? null, thread ?? null, this.now(), key);
    this.courier.changed(key);
  }
}

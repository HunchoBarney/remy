import { Refusal } from "./calendar.ts";
import { type MailCompose, type MailOut, SEND_HOLD_MAX_MS, SEND_HOLD_MS } from "./mail-contract.ts";
import { FRAME_BYTES, jsonBytes } from "./mail-read.ts";
import type { WrittenDraft } from "./mail-send.ts";
import type { Sql } from "./memory.ts";
import { sameReceipt } from "./saved-replies.ts";
import { replySnapshot, REVIEW_REPLY } from "./reply-checks.ts";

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

export interface ApprovedDraft { draft: string; revision: string; version?: number }
type Pending = MailCompose & { approved?: ApprovedDraft; repeat?: boolean; disputed?: true };
export const topic = (subject: string) => subject.replace(/^(?:\s*(?:re|fwd?)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim().toLowerCase();


export interface MailCourier {
  pendingHome?(mail: MailCompose): Promise<{ at: number; disputed: boolean } | undefined>;
  /** Sends it, once. */
  deliver(mail: MailCompose, written: (draft: WrittenDraft) => void, approved?: ApprovedDraft): Promise<string | undefined>;
  /** Looks for it in Gmail's Sent mail. With `asked`, a copy from before the last email he had by then was another reply. */
  sent(mail: MailCompose, since: number, asked?: number, written?: WrittenDraft): Promise<{ thread?: string } | undefined>;
  /** Gmail has it: whatever it was drafted as can go. */
  gone(mail: MailCompose, approved?: ApprovedDraft): Promise<void>;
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
  }

  private rows(where = LIVE, ...values: string[]) {
    return this.sql.exec(`SELECT key, account, state, at, due, tried, mail, thread, error FROM mail_outbox WHERE ${where} ORDER BY at DESC`, ...values).toArray().map((row) => ({
      key: String(row.key), account: String(row.account), state: String(row.state) as State, at: Number(row.at),
      due: row.due == null ? undefined : Number(row.due), tried: row.tried == null ? undefined : Number(row.tried),
      mail: row.mail == null ? undefined : JSON.parse(String(row.mail)) as Pending, thread: row.thread == null ? undefined : String(row.thread), error: row.error == null ? undefined : String(row.error),
    }));
  }

  private row(key: string) { return this.rows("key = ?", key)[0]; }

  hasKey(key: string) { return this.row(key) !== undefined; }

  olderReply(compose: MailCompose) {
    const row = this.row(compose.key), mail = row?.mail;
    if (row?.state !== "unsure" || !mail?.thread || mail.forward || mail.seen || mail.shown) return;
    const { approved: _, repeat: __, disputed, ...original } = mail;
    if (row.account !== compose.account || replySnapshot(original) !== replySnapshot(compose)) throw new Refusal(REVIEW_REPLY);
    const since = row.tried;
    return {
      stamp: [row.at, row.tried],
      proof: async () => {
        if (disputed || !since || this.unchecked(row.key)) return false;
        const copy = await this.courier.sent(original, since).catch(() => undefined);
        return copy?.thread === mail.thread && !await this.courier.pendingHome?.(original);
      },
      confirm: () => {
        if (JSON.stringify(this.row(row.key)) !== JSON.stringify(row)) throw new Refusal(REVIEW_REPLY);
        if (!since || this.rivals(original).length || this.unsureFromHome(original.account, mail.thread!, original.to[0], original.text) ||
            this.sentFromHome(original.account, mail.thread!, original.to[0], original.text, since)) return;
        this.set(row.key, "sent", undefined, mail.thread);
      },
    };
  }

  undone(key: string, account: string) {
    const row = this.row(key);
    return row?.account === account && row.state === "gone" && row.error === UNDONE;
  }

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
    const compact = ({ compose, ...item }: MailOut) => compose ? { ...item, more: true as const, draft: compose.draft } : item;
    let left = FRAME_BYTES - jsonBytes(items.map(compact));
    return items.map(({ compose, ...item }) => {
      if (!compose) return item;
      left -= jsonBytes(compose);
      return left > 0 ? { ...item, compose } : compact({ ...item, compose });
    });
  }

  /** One of them, with what he wrote. */
  item(key: string): MailOut {
    const found = this.whole().find((item) => item.key === key);
    if (!found) throw new Refusal("That message isn't waiting any more");
    return found;
  }

  /** Where a reply of his in this conversation is: one Gmail doesn't have for sure, or one it just got since the email from `asked`. */
  replying(account: string, thread: string, asked: number, key?: string): MailOut["state"] | "home" | undefined {
    if (this.fromHome.has(`${account}:${thread}`)) return "home";
    const states = this.rows().flatMap((row) => row.account === account && row.mail?.thread === thread && !row.mail.forward && row.state !== "gone"
      && !(key && key !== row.key && row.state === "unsure" && row.tried === undefined && this.unchecked(row.key))
      && (row.state !== "sent" || row.at > Math.max(asked, this.now() - JUST_SENT_MS)) ? [row.state] : []);
    return states.find((state) => state === "sending" || state === "held") ?? states.find((state) => state === "unsure") ?? states.find((state) => state !== "sent") ?? states[0];
  }

  /** Home is sending a reply in this conversation, saved as `draft` if he wrote it in Mail, so nothing else can until it's settled. Call the answer then, with whether Gmail refused it, or didn't say. */
  sendingFromHome(account: string, thread: string, person: string, text: string, draft?: string, subject?: string, competing = false, at = this.now()): (refused: boolean, unsure?: boolean) => void {
    const key = `${account}:${thread}`;
    this.fromHome.add(key);
    const id = crypto.randomUUID();
    const prior = this.unsureFromHome(account, thread, person, text);
    this.sql.exec("INSERT INTO mail_from_home (id, account, thread, person, text, draft, at, unsure) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", id, account, thread, person.toLowerCase(), text, draft ?? null, at, prior || competing ? 2 : 1);
    return (refused, unsure = false) => {
      this.fromHome.delete(key);
      if (refused) this.sql.exec("DELETE FROM mail_from_home WHERE id = ?", id);
      else {
        prior?.settle(false);
        this.dispute({ account, thread, to: [person], text, subject });
        if (!unsure) this.sql.exec("UPDATE mail_from_home SET unsure = NULL WHERE id = ?", id);
      }
    };
  }

  private contested(mail: Pending, since: number, thread?: string) {
    if (this.row(mail.key)?.mail?.disputed) return true;
    if (!thread || mail.thread || mail.forward || mail.draft_files || mail.files?.length) return false;
    return this.sql.exec("SELECT text FROM mail_from_home WHERE account = ? AND thread = ? AND person = ? AND (at >= ? OR unsure IS NOT NULL)", mail.account, thread, mail.to[0].toLowerCase(), since)
      .toArray().some((row) => sameReceipt(row.text, mail.text));
  }

  rivals(other: Pick<MailCompose, "account" | "to" | "text"> & Partial<MailCompose>): Pending[] {
    const matches: Pending[] = [];
    if (other.forward || other.draft_files || other.files?.length) return matches;
    for (const { key, mail, tried } of this.rows("account = ? AND (state IN ('sending', 'unsure') OR (state = 'held' AND tried IS NOT NULL))", other.account)) {
      if (!mail || key === other.key || mail.forward || mail.draft_files || mail.files?.length) continue;
      if (tried === undefined && this.unchecked(key)) continue;
      if (mail.thread ? mail.thread !== other.thread : other.subject && other.subject.length < 200 && topic(mail.subject) !== topic(other.subject)) continue;
      if (mail.to[0].toLowerCase() !== other.to[0].toLowerCase() || !sameReceipt(other.text, mail.text)) continue;
      if (!other.key && (mail.to.length !== 1 || mail.cc?.length || mail.bcc?.length)) continue;
      matches.push(mail);
    }
    return matches;
  }

  private dispute(other: Pick<MailCompose, "account" | "to" | "text"> & Partial<MailCompose>) {
    for (const mail of this.rivals(other)) {
      if (!mail.disputed) this.sql.exec("UPDATE mail_outbox SET mail = ? WHERE key = ?", JSON.stringify({ ...mail, disputed: true }), mail.key);
    }
  }


  sentFromHome(account: string, thread: string, person: string, text: string, after: number): boolean {
    return this.sql.exec("SELECT text FROM mail_from_home WHERE key IS NULL AND unsure IS NULL AND account = ? AND thread = ? AND person = ? AND at >= ?", account, thread, person.toLowerCase(), after)
      .toArray().some((row) => sameReceipt(row.text, text));
  }

  /** When Home first sent these words here without Gmail saying whether they went. Call `settle` once Gmail's Sent has told. */
  unsureFromHome(account: string, thread: string, person: string, text: string): { at: number; text: string; disputed: boolean; dispute(): void; settle(went: boolean): void } | undefined {
    const rows = this.sql.exec("SELECT id, at, text, unsure FROM mail_from_home WHERE key IS NULL AND unsure IS NOT NULL AND account = ? AND thread = ? AND person = ? ORDER BY at", account, thread, person.toLowerCase()).toArray()
      .filter((row) => sameReceipt(row.text, text));
    return rows[0] && {
      disputed: rows.length > 1 || rows[0].unsure === 2, at: Number(rows[0].at), text: String(rows[0].text),
      dispute: () => {
        for (const { id } of rows) this.sql.exec("UPDATE mail_from_home SET unsure = 2 WHERE id = ? AND unsure IS NOT NULL", String(id));
      },
      settle: (went) => {
        for (const { id } of rows) this.sql.exec(went ? "UPDATE mail_from_home SET unsure = NULL WHERE id = ?" : "DELETE FROM mail_from_home WHERE id = ?", String(id));
      },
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

  private homeSent(mail: Pending, pressed: number): { at: number; asked: number } | undefined {
    if (!mail.thread || mail.forward || mail.to.length !== 1 || mail.cc?.length || mail.bcc?.length || mail.files?.length || mail.draft_files) return undefined;
    const row = this.sql.exec(`SELECT key, at, draft, asked, text FROM mail_from_home WHERE key = ? OR (key IS NULL AND account = ? AND thread = ? AND person = ? AND (at > ? OR unsure IS NOT NULL))
      ORDER BY key IS NULL, draft IS ? DESC, at`, mail.key, mail.account, mail.thread, mail.to[0].toLowerCase(), pressed - SHOWN_MS, mail.draft ?? null).toArray().find((one) => one.key === mail.key || sameReceipt(one.text, mail.text));
    if (!row) return undefined;
    const at = Number(row.at);
    return { at, asked: row.asked != null ? Number(row.asked) : mail.repeat && mail.draft && row.draft === mail.draft && (mail.base === undefined || mail.base <= at) ? at : pressed };
  }

  /** Whether this one was never handed to Gmail, only looked for as a reply Home had sent. */
  private unchecked(key: string): boolean {
    return this.sql.exec("SELECT 1 FROM mail_from_home WHERE key = ?", key).toArray().length > 0;
  }

  /** Whether another message he pressed Send on will take this draft with it. */
  claims(account: string, draft: string, key: string): boolean {
    return this.rows().some((row) => row.account === account && row.key !== key && (row.mail?.approved?.draft ?? row.mail?.draft) === draft && row.state !== "sent");
  }

  private whole(): MailOut[] {
    this.prune();
    return this.rows().flatMap(({ key, account, state, at, due, mail: pending, thread, error }): MailOut[] => {
      if (state === "gone" || !pending) return [];
      const { approved: _, repeat: __, disputed: ___, ...mail } = pending;
      return [{
        key, account, state, to: mail.to, subject: mail.subject, at, ...(thread ?? mail.thread ? { thread: thread ?? mail.thread } : {}), ...(state === "held" && due ? { due } : {}),
        ...(error ? { error } : {}), ...(state === "held" || state === "failed" || state === "unsure" ? { compose: mail } : {}),
      }];
    });
  }

  private prune(): void {
    this.sql.exec("UPDATE mail_outbox SET state = 'gone', mail = NULL, thread = NULL WHERE state = 'sent' AND at < ?", this.now() - SHOWN_MS);
    this.sql.exec("DELETE FROM mail_outbox WHERE state = 'gone' AND at < ?", this.now() - REMEMBERED_MS);
    this.sql.exec("DELETE FROM mail_from_home WHERE (at < ? OR (at < ? AND unsure IS NULL)) AND (key IS NULL OR key NOT IN (SELECT key FROM mail_outbox WHERE state NOT IN ('sent', 'gone')))", this.now() - REMEMBERED_MS, this.now() - HOME_KEPT_MS);
  }

  /** Takes a message to send once Undo has passed. The same key again is the same message, unless he's trying one that failed again. */
  hold(mail: MailCompose, hold: unknown = SEND_HOLD_MS, approved?: ApprovedDraft, repeat = false): void {
    const before = this.row(mail.key);
    if (before && before.state !== "failed" && before.state !== "unsure") return;
    const now = this.now();
    if (mail.thread && !mail.forward && this.fromHome.has(`${mail.account}:${mail.thread}`)) throw new Refusal("Your reply from Home is already on its way");
    const due = now + Math.min(SEND_HOLD_MAX_MS, Math.max(0, typeof hold === "number" && Number.isFinite(hold) ? hold : SEND_HOLD_MS));
    if (before?.state === "failed" && before.mail?.thread && !before.mail.forward) {
      const { approved: _, repeat: __, disputed: ___, ...original } = before.mail;
      const body = ({ shown: _shown, ...words }: MailCompose) => replySnapshot(words);
      if (body(original) !== body(mail)) throw new Refusal(REVIEW_REPLY);
    }
    if (before?.state === "unsure") {
      if (!before.mail) throw new Refusal(NO_ANSWER);
      const { approved: original, repeat: _, disputed: __, ...attempt } = before.mail;
      if (attempt.thread && !attempt.forward && !attempt.seen && !attempt.shown && (mail.seen || mail.shown)) throw new Refusal(REVIEW_REPLY);
      const envelope = ({ seen: _seen, shown: _shown, draft, opened, ...body }: MailCompose) =>
        JSON.stringify(attempt.thread || attempt.draft ? { ...body, draft, opened } : body);
      if (envelope(attempt) !== envelope(mail)) throw new Refusal(NO_ANSWER);
      mail = { ...mail, seen: attempt.seen, shown: attempt.shown };
      if (!original || original.draft !== approved?.draft || original.revision !== approved.revision || original.version !== approved.version) approved = undefined;
    }
    const pending: Pending = { ...mail, ...(before?.state === "unsure" && before.mail?.disputed && { disputed: true }), ...(approved && { approved }), ...(repeat && { repeat }) };
    this.sql.exec("INSERT OR REPLACE INTO mail_outbox (key, account, state, at, due, tried, mail) VALUES (?, ?, 'held', ?, ?, ?, ?)",
      mail.key, mail.account, now, due, before?.state === "unsure" ? before.tried ?? (this.unchecked(mail.key) ? null : before.at) : null, JSON.stringify(pending));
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

  private async send(mail: Pending, pressed: number, tried?: number): Promise<void> {
    let home = tried === undefined ? this.homeSent(mail, pressed) : undefined;
    let disputed = false;
    if (tried === undefined && mail.thread && !mail.forward && mail.to.length === 1 && !mail.cc?.length && !mail.bcc?.length && !mail.files?.length && !mail.draft_files) {
      try {
        const pending = await this.courier.pendingHome?.(mail);
        if (pending) {
          disputed = pending.disputed;
          home = { at: pending.at, asked: home?.asked ?? pressed };
        }
      } catch (error) {
        return this.set(mail.key, "failed", this.courier.reason(error));
      }
      if (this.row(mail.key)?.state !== "held") return;
    }
    const earlier = tried ?? home?.at;
    if (earlier !== undefined) {
      const found = await this.courier.sent(mail, earlier, home?.asked).then((copy) => ({ copy }), () => undefined);
      if (this.row(mail.key)?.state !== "held") return;
      const rival = home && mail.thread && found?.copy && (disputed || this.unsureFromHome(mail.account, mail.thread, mail.to[0], mail.text)?.disputed);
      if (!found || rival || (tried !== undefined && this.contested(mail, tried, found.copy?.thread))) {
        // Tried again, it's looked for as the same reply, however long after.
        if (home && !this.unchecked(mail.key)) this.sql.exec("INSERT INTO mail_from_home (id, account, thread, person, text, at, key, asked) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", crypto.randomUUID(), mail.account, mail.thread!, "", "", home.at, mail.key, home.asked);
        return this.set(mail.key, "unsure", NO_ANSWER);
      }
      if (found.copy) {
        if (home) return this.set(mail.key, "sent", undefined, found.copy.thread);
        this.sql.exec("UPDATE mail_outbox SET state = 'sending', tried = ? WHERE key = ?", earlier, mail.key);
        return this.sent(mail, found.copy.thread);
      }
    }
    const started = this.now();
    this.sql.exec("UPDATE mail_outbox SET state = 'sending', tried = ? WHERE key = ?", started, mail.key);
    this.courier.changed();
    let thread: string | undefined, written: WrittenDraft | undefined;
    try {
      thread = await this.courier.deliver(mail, (draft) => { written = draft; }, mail.approved);
    } catch (error) {
      if (this.courier.unclear(error)) return this.settle(mail, started, written);
      if (written?.files && mail.draft_files && mail.opened) {
        this.sql.exec("UPDATE mail_outbox SET mail = ? WHERE key = ? AND state = 'sending'", JSON.stringify({ ...mail, opened: written.revision, draft_evidence: written.evidence }), mail.key);
      }
      return this.set(mail.key, "failed", this.courier.reason(error));
    }
    await this.sent(mail, thread);
  }

  /** Nobody confirmed it: look in Sent, twice, since Gmail can still be filing it. Only finding it proves it went. */
  private async settle(mail: MailCompose, since: number, written?: WrittenDraft): Promise<void> {
    this.dispute(mail);
    for (let i = 0; i < 2; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, this.recheckMs));
      const copy = await this.courier.sent(mail, since, undefined, written).catch(() => undefined);
      if (copy && !this.contested(mail, since, copy.thread)) return this.sent(mail, copy.thread);
    }
    this.set(mail.key, "unsure", NO_ANSWER);
  }

  private async sent(mail: Pending, thread?: string): Promise<void> {
    this.dispute(mail);
    await this.courier.gone(mail, mail.approved);
    this.set(mail.key, "sent", undefined, thread);
  }

  private set(key: string, state: MailOut["state"], error?: string, thread?: string): void {
    const mail = state === "sent" ? this.row(key)?.mail : undefined;
    if (mail) this.sql.exec("UPDATE mail_outbox SET mail = ? WHERE key = ?", JSON.stringify({ key, account: mail.account, to: mail.to, subject: mail.subject, text: "", ...(mail.thread ? { thread: mail.thread } : {}) } satisfies MailCompose), key);
    this.sql.exec("UPDATE mail_outbox SET state = ?, error = ?, thread = COALESCE(?, thread), at = ?, due = NULL WHERE key = ? AND state != 'gone'", state, error ?? null, thread ?? null, this.now(), key);
    this.courier.changed(key);
  }
}

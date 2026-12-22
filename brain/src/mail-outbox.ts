import { Refusal } from "./calendar.ts";
import { same } from "./feed.ts";
import { type MailCompose, type MailOut, SEND_HOLD_MAX_MS, SEND_HOLD_MS } from "./mail-contract.ts";
import { FRAME_BYTES, jsonBytes } from "./mail-read.ts";
import type { Sql } from "./memory.ts";
import { sendSecond, type SentCopy } from "./sent-copy.ts";

/** A message that couldn't go out within this long of when it was due isn't sent later without him. */
export const LATE_MS = 3 * 60_000;
/** How long a sent message stays in the list, without its words, for Home to catch up, and how long its key and Gmail's id for it are remembered: longer while another is unsure, which it could be taken for. */
const SHOWN_MS = 10 * 60_000;
const REMEMBERED_MS = 24 * 60 * 60_000;
const NO_ANSWER = "Gmail didn't say whether it sent";

export interface MailCourier {
  /** Sends it, once. */
  deliver(mail: MailCompose): Promise<{ id?: string; thread?: string }>;
  /** Looks in Gmail's Sent mail for what may be it. */
  sent(mail: MailCompose, since: number): Promise<SentCopy[]>;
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

const lower = (all: string[]) => all.map((one) => one.toLowerCase()).sort().join();
/** Whether `one` in Sent could be taken for `other`. One that went no longer has its words. */
const alike = (one: MailCompose, other: MailCompose, wordless: boolean) => one.account === other.account && one.thread === other.thread && !one.forward === !other.forward
  && lower(one.to) === lower(other.to) && (!!one.thread || one.subject === other.subject) && (wordless || !other.text.trim() || same(one.text, other.text));

/**
 * Messages he pressed Send on, from then until Gmail has them. Each is stored before anything else happens, so a
 * restart never loses one, and marked before its one call to Gmail, so nothing ever sends one twice on its own.
 */
export class MailOutbox {
  private readonly working = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly sql: Sql, private readonly courier: MailCourier, private readonly now = () => Date.now(), private readonly recheckMs = 3000) {
    sql.exec(`CREATE TABLE IF NOT EXISTS mail_outbox (key TEXT PRIMARY KEY, account TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL,
      due INTEGER, tried INTEGER, mail TEXT, thread TEXT, error TEXT, message TEXT)`);
    if (!sql.exec("PRAGMA table_info(mail_outbox)").toArray().some((row) => row.name === "message")) sql.exec("ALTER TABLE mail_outbox ADD COLUMN message TEXT");
  }

  private rows() {
    return this.sql.exec("SELECT key, account, state, at, due, tried, mail, thread, error, message FROM mail_outbox ORDER BY at DESC").toArray().map((row) => ({
      key: String(row.key), account: String(row.account), state: String(row.state) as State, at: Number(row.at),
      due: row.due == null ? undefined : Number(row.due), tried: row.tried == null ? undefined : Number(row.tried),
      mail: row.mail == null ? undefined : JSON.parse(String(row.mail)) as MailCompose, thread: row.thread == null ? undefined : String(row.thread), error: row.error == null ? undefined : String(row.error),
      message: row.message == null ? undefined : String(row.message),
    }));
  }

  private row(key: string) { return this.rows().find((row) => row.key === key); }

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

  private whole(): MailOut[] {
    this.prune();
    return this.rows().flatMap(({ key, account, state, at, due, mail, thread, error }): MailOut[] => state === "gone" || !mail ? [] : [{
      key, account, state, to: mail.to, subject: mail.subject, at, ...(thread ?? mail.thread ? { thread: thread ?? mail.thread } : {}), ...(state === "held" && due ? { due } : {}),
      ...(error ? { error } : {}), ...(state === "held" || state === "failed" || state === "unsure" ? { compose: mail } : {}),
    }]);
  }

  private prune(): void {
    this.sql.exec("UPDATE mail_outbox SET state = 'gone', mail = NULL, thread = NULL WHERE state = 'sent' AND at < ?", this.now() - SHOWN_MS);
    this.sql.exec("DELETE FROM mail_outbox WHERE state = 'gone' AND at < ? AND NOT EXISTS (SELECT 1 FROM mail_outbox WHERE state = 'unsure')", this.now() - REMEMBERED_MS);
  }

  /** Takes a message to send once Undo has passed. The same key again is the same message, unless he's trying one that failed again. */
  hold(mail: MailCompose, hold: unknown = SEND_HOLD_MS): void {
    const before = this.row(mail.key);
    if (before && before.state !== "failed" && before.state !== "unsure") return;
    const now = this.now();
    const due = now + Math.min(SEND_HOLD_MAX_MS, Math.max(0, typeof hold === "number" && Number.isFinite(hold) ? hold : SEND_HOLD_MS));
    this.sql.exec("INSERT OR REPLACE INTO mail_outbox (key, account, state, at, due, tried, mail) VALUES (?, ?, 'held', ?, ?, ?, ?)",
      mail.key, mail.account, now, due, before?.tried ?? null, JSON.stringify(mail));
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
    this.forget(key);
  }

  /** He has dealt with one that failed or that nobody is sure about. */
  clear(key: string): void {
    const state = this.row(key)?.state;
    if (state === "failed" || state === "unsure" || state === "sent") this.forget(key);
  }

  private forget(key: string): void {
    this.sql.exec("UPDATE mail_outbox SET state = 'gone', mail = NULL, thread = NULL, error = NULL, at = ? WHERE key = ?", this.now(), key);
    this.courier.changed();
  }

  /** A mailbox was removed: nothing goes out from it, and its words are deleted. */
  drop(account: string): void {
    this.sql.exec("UPDATE mail_outbox SET state = 'gone', mail = NULL, thread = NULL, error = NULL, at = ? WHERE account = ? AND state != 'gone'", this.now(), account);
    this.courier.changed();
  }

  /** When the brain has to be awake for one next. */
  next(): number | undefined {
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
      return this.hands(row.key, () => this.send(row.mail!, row.tried));
    }));
  }

  private async hands(key: string, work: () => Promise<void>): Promise<void> {
    this.working.add(key);
    try { await work(); } finally { this.working.delete(key); }
  }

  private async send(mail: MailCompose, earlier?: number): Promise<void> {
    if (earlier !== undefined) {
      const found = await this.copy(mail, earlier).then((copy) => ({ copy }), () => undefined);
      if (this.row(mail.key)?.state !== "held") return;
      if (!found) return this.set(mail.key, "unsure", NO_ANSWER);
      if (found.copy) return this.sent(mail, found.copy.thread);
    }
    const since = earlier ?? this.now();
    this.sql.exec("UPDATE mail_outbox SET state = 'sending', tried = ? WHERE key = ?", since, mail.key);
    this.courier.changed();
    let went: { id?: string; thread?: string };
    try {
      went = await this.courier.deliver(mail);
    } catch (error) {
      if (this.courier.unclear(error)) return this.settle(mail, since);
      this.sql.exec("UPDATE mail_outbox SET tried = ? WHERE key = ?", earlier ?? null, mail.key);
      return this.set(mail.key, "failed", this.courier.reason(error));
    }
    if (went.id) this.sql.exec("UPDATE mail_outbox SET message = ? WHERE key = ?", went.id, mail.key);
    await this.sent(mail, went.thread);
  }

  /** Nobody confirmed it: look in Sent, twice, since Gmail can still be filing it. Only finding it proves it went. */
  private async settle(mail: MailCompose, since: number): Promise<void> {
    for (let i = 0; i < 2; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, this.recheckMs));
      const copy = await this.copy(mail, since).catch(() => undefined);
      if (copy) return this.sent(mail, copy.thread);
    }
    this.set(mail.key, "unsure", NO_ANSWER);
  }

  /** The email in Sent that is surely this one, kept as its proof so it never stands for another. Throws when one may be it and nothing says so. */
  private async copy(mail: MailCompose, since: number): Promise<SentCopy | undefined> {
    const found = await this.courier.sent(mail, since);
    const others = this.rows().filter((row) => row.key !== mail.key);
    const free = found.filter((copy) => !copy.id || !others.some((row) => row.message === copy.id));
    const twins = others.filter((row) => row.tried !== undefined && !row.message && row.mail && alike(row.mail, mail, row.state === "sent"));
    const copy = free.find((copy) => copy.sure && !twins.some((row) => copy.at >= sendSecond(row.tried!)));
    if (!copy && free.length) throw new Error("Nothing says which email that is");
    if (copy?.id) this.sql.exec("UPDATE mail_outbox SET message = ? WHERE key = ?", copy.id, mail.key);
    return copy;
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

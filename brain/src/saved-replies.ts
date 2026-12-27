import type { MailCompose, MailOutState } from "./mail-contract.ts";
import type { UnsentDraft } from "./mail-read.ts";
import type { Sql } from "./memory.ts";

/** Longer replies are left for Mail to show. */
export const TEXT_MAX = 10_000;
/** How long a change may go unanswered by Gmail before it counts as failed. */
const SAVING_MS = 60_000;
/** How long Gmail may take to list a draft it has just saved. */
const LISTED_MS = 30_000;
/** How long a save that failed is pointed to although Gmail has no draft: his words are only in Mail then. */
const LOST_MS = 60 * 60_000;
const KEPT_MS = 30 * 24 * 60 * 60_000;
/** How long a reply that is over is remembered: longer than a Mac keeps words he hasn't sent (90 days). */
const OVER_MS = 100 * 24 * 60 * 60_000;
/** What an agent's draft is kept under until he writes in it himself. */
export const AGENT_DRAFT = "agent-";

export interface SavedReply {
  /** When it was last saved. Never the same twice for one conversation. */
  version: number;
  /** His words, when they go to one person with nothing attached; "" for a reply only Mail can show. */
  text: string;
  to?: string;
  /** Its Gmail draft. */
  draft?: string;
  revision?: string;
  tracked?: string;
  /** Saving: Gmail hasn't answered his last change yet. Failed: it didn't take his last words. Native: written in Gmail, so all that's known is that it's there. */
  state: "saving" | "saved" | "failed" | "native";
  /** He had saved one in Mail before he changed it in Gmail. */
  replaced?: true;
  /** The feed item Home sent this reply for without Gmail saying whether it went, whatever he has written since. */
  tried?: string;
  /** What Gmail's copy may say while it is still this one, his last words first. None for a row from before they were kept. */
  copies: string[];
  /** The message in Mail it was saved from. */
  composer?: string;
}

/** Why a reply is over, as feed_over's `refused` counts them. */
const WHY = ["sent", "refused", "discarded"] as const;
type Why = typeof WHY[number];

/** A reply that is over: it went, or he sent another instead (`refused`). `live` until its Gmail draft is known to be gone. */
export interface OverReply { id: number; thread: string; draft?: string; to?: string; copies: string[]; refused: boolean; at: number }

/** A reply from Home and what it was made from: the version of his own it is (`saved`, `edited` once he changed it there), or the one he saw and set aside (`over`). */
export interface HomeReply { text: string; saved?: unknown; edited?: unknown; over?: unknown; /** The message in Mail these words are. */ key?: string }

/**
 * Why a reply sent from Home can't go: his own in the same conversation is newer than the one it showed, or already on
 * its way. `shown` is what Home may offer of `saved`. A Home from before saved replies names no version.
 */
export function staleReply(reply: HomeReply, saved: SavedReply | undefined, shown: string | undefined, suggested: string | undefined, waiting: MailOutState | "home" | undefined): string | undefined {
  if (waiting === "home") return "Your reply is already on its way.";
  if (waiting === "held" || waiting === "sending") return "Your reply from Mail is already on its way.";
  if (waiting === "failed") return "Your reply in Mail didn't send. Send it again or remove it there first.";
  if (waiting === "unsure") return "Your reply from Mail may already have sent. Check it in Mail first.";
  if (waiting === "sent") return "You just answered this from Mail. Check the conversation first.";
  if (saved?.state === "saving") return "Mail is still saving your reply. Try again in a moment.";
  if ((saved?.state === "saved" && !saved.text) || (saved?.state === "failed" && saved.draft)) return "You have an unsent draft. Review it in Mail before sending.";
  const same = shown?.trim() === reply.text;
  const fits = reply.key !== undefined && saved?.composer === reply.key && saved.state !== "native" ? true
    : reply.over !== undefined ? reply.over === saved?.version
    : reply.saved !== undefined ? reply.saved === saved?.version && shown !== undefined && (same || reply.edited === true)
    : !saved || same || (saved.state === "native" && !saved.replaced && reply.text !== suggested?.trim());
  return fits ? undefined : "Your reply changed in Mail. Check it, then send.";
}

const words = (text: string) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
export const sameWords = (copy: unknown, text: string) => typeof copy === "string" && words(copy) === words(text);
/** The email a reply answers, quoted under a dated line to the very end: anything he wrote below that isn't part of it. */
const QUOTED = /\n *On (?=[^\n]*\d)[^\n]{1,300}wrote: *(?:\n *(?:>[^\n]*)?)*$/;
/** Whether a draft in Gmail still says exactly what was saved, also with the email it answers quoted under it. */
export const unchanged = (copy: unknown, text: string) => typeof copy === "string" && [copy, copy.replace(/\r/g, "").replace(/&gt;/g, ">").replace(QUOTED, "")].some((one) => sameWords(one, text));
export const sameReceipt = (first: unknown, second: string) => typeof first === "string" && (unchanged(first, second) || unchanged(second, first));
/** Whether a draft with these words, and this id if Gmail gave one, is the reply that is over. */
export const isOver = (over: OverReply, draft: string | undefined, copy: unknown) =>
  !!over.draft && (!draft || draft === over.draft) && over.copies.some((text) => unchanged(copy, text));

/**
 * The reply he has begun in a conversation and not sent, one for each, so Home offers what he wrote last instead of
 * what Remy suggested before it. By the mailbox's hash, as in a feed item's id, and Gmail's conversation id.
 */
export class SavedReplies {
  private readonly native = new Map<string, { version: number; message: string }>();
  private readonly attempts = new Map<string, { version: number; draft: string; revision: string }>();

  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now) {
    sql.exec("CREATE TABLE IF NOT EXISTS feed_unsure (item TEXT PRIMARY KEY, at INTEGER NOT NULL, text TEXT NOT NULL)");
    if (!sql.exec("SELECT 1 FROM pragma_table_info('feed_unsure') WHERE name = 'disputed'").toArray().length) sql.exec("ALTER TABLE feed_unsure ADD COLUMN disputed INTEGER");
    if (!sql.exec("SELECT 1 FROM pragma_table_info('feed_unsure') WHERE name = 'approvals'").toArray().length) sql.exec("ALTER TABLE feed_unsure ADD COLUMN approvals TEXT");
    sql.exec(`CREATE TABLE IF NOT EXISTS feed_saved (mailbox TEXT NOT NULL, thread TEXT NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL,
      person TEXT, draft TEXT, composer TEXT, state TEXT NOT NULL, since INTEGER NOT NULL, tried TEXT, PRIMARY KEY (mailbox, thread))`);
    if (!sql.exec("SELECT 1 FROM pragma_table_info('feed_saved') WHERE name = 'copies'").toArray().length) sql.exec("ALTER TABLE feed_saved ADD COLUMN copies TEXT");
    sql.exec(`CREATE TABLE IF NOT EXISTS feed_over (id INTEGER PRIMARY KEY, mailbox TEXT NOT NULL, thread TEXT NOT NULL, draft TEXT, composer TEXT,
      person TEXT, copies TEXT NOT NULL, refused INTEGER NOT NULL, live INTEGER NOT NULL, at INTEGER NOT NULL)`);
    sql.exec("CREATE TABLE IF NOT EXISTS feed_made (draft TEXT PRIMARY KEY, message TEXT NOT NULL, remys INTEGER NOT NULL, at INTEGER NOT NULL)");
  }

  changedInChat(draft: string): boolean {
    if (!this.sql.exec("SELECT 1 FROM feed_saved WHERE draft = ? UNION ALL SELECT 1 FROM feed_over WHERE draft = ? AND live = 1 LIMIT 1", draft, draft).toArray().length) return false;
    this.untrack(draft);
    return true;
  }
  untrack(draft: string): void {
    this.sql.exec("DELETE FROM feed_made WHERE draft = ?", draft);
    this.sql.exec("UPDATE feed_over SET live = 0, draft = NULL WHERE draft = ? AND live = 1", draft);
  }


  /**
   * This draft was saved from here as `message`; changed in Gmail, it's another one. Remy wrote it for him in Chat, or gave
   * one new words (`again`, which stays whose it was), or an agent did, unless it holds his own words (`saved`).
   */
  made(draft: string, message: string, how: "written" | "again" | "agent" | "saved"): void {
    this.sql.exec("DELETE FROM feed_made WHERE at < ?", this.now() - OVER_MS);
    if (this.messageIn(draft) !== message) this.sql.exec("UPDATE feed_over SET live = 0, draft = NULL WHERE draft = ? AND live = 1", draft);
    if (how === "again") this.sql.exec("UPDATE feed_made SET message = ?, at = ? WHERE draft = ?", message, this.now(), draft);
    else this.sql.exec("INSERT OR REPLACE INTO feed_made (draft, message, remys, at) VALUES (?, ?, ?, ?)", draft, message, { written: 1, agent: 2, saved: 0 }[how], this.now());
  }

  /** The drafts there that Remy didn't write in Chat, or that he has changed since. */
  notMade<T extends UnsentDraft>(drafts: T[]): T[] {
    return drafts.filter(({ id }) => !this.sql.exec("SELECT 1 FROM feed_made WHERE message = ? AND remys = 1", id).toArray().length);
  }

  messageIn(draft: string | undefined): string | undefined {
    const row = draft === undefined ? undefined : this.sql.exec("SELECT message FROM feed_made WHERE draft = ?", draft).toArray()[0];
    return row && String(row.message);
  }

  /** The drafts in a conversation that he began himself: none of Remy's or an agent's that he hasn't changed, none that is over, and not the reply kept here if he `picked` that one. One Gmail gave no words for can't be told from another by them. */
  his(mailbox: string | undefined, thread: string, drafts: UnsentDraft[], picked = false): UnsentDraft[] {
    const row = mailbox === undefined ? undefined : this.find(mailbox, thread), over = mailbox === undefined ? [] : this.over(mailbox, thread);
    const known = row && (picked || (row.composer?.startsWith(AGENT_DRAFT) && row.state !== "native")) ? row : undefined;
    const message = this.messageIn(known?.draft);
    return drafts.filter(({ id, text }) => {
      if (this.sql.exec("SELECT 1 FROM feed_made WHERE message = ? AND remys > 0", id).toArray().length) return false;
      if (known?.state === "native") return id !== known.revision || text.length > TEXT_MAX || unchanged(text, "") || text !== known.copies[0];
      if (message === id) return !known?.text && unchanged(text, "");
      return unchanged(text, "") || !over.some((one) => this.messageIn(one.draft) === id && isOver(one, undefined, text));
    });
  }

  any(mailbox: string): boolean {
    return this.sql.exec("SELECT 1 FROM feed_saved WHERE mailbox = ? LIMIT 1", mailbox).toArray().length > 0;
  }

  find(mailbox: string, thread: string): SavedReply | undefined {
    const row = this.sql.exec("SELECT version, text, person, draft, composer, state, since, tried, copies FROM feed_saved WHERE mailbox = ? AND thread = ?", mailbox, thread).toArray()[0];
    if (!row) return undefined;
    const state = row.state === "saving" && this.now() - Number(row.since) >= SAVING_MS ? "failed" : row.state as SavedReply["state"];
    const observed = state === "native" && this.native.get(`${mailbox}:${thread}`);
    return { version: Number(row.version), text: state === "failed" ? "" : String(row.text), ...(row.person == null ? {} : { to: String(row.person) }),
      ...(observed && observed.version === Number(row.version) ? { revision: observed.message } : {}),
      ...(state === "saved" && row.draft != null ? { tracked: this.messageIn(String(row.draft)) } : {}),
      ...(row.draft == null ? {} : { draft: String(row.draft) }), state,
      ...(state === "native" && row.composer != null ? { replaced: true as const } : {}), ...(row.tried == null ? {} : { tried: String(row.tried) }),
      ...(row.composer ? { composer: String(row.composer) } : {}), copies: row.copies != null ? JSON.parse(String(row.copies)) as string[] : row.text ? [String(row.text)] : [] };
  }

  /** Mail is about to save this reply: from here on it's what he wrote last. Returns its version, for `saved`. */
  saving(mailbox: string, thread: string, mail: MailCompose): number {
    this.sql.exec("DELETE FROM feed_saved WHERE version < ?", this.now() - KEPT_MS);
    const plain = mail.to.length === 1 && !mail.cc?.length && !mail.bcc?.length && !mail.files?.length && !mail.draft_files && mail.text.length <= TEXT_MAX && mail.text.trim();
    return this.put(mailbox, thread, { text: plain ? mail.text : "", to: plain ? mail.to[0].toLowerCase() : undefined, draft: mail.draft, composer: mail.key, state: "saving",
      copies: [mail.text, ...(this.find(mailbox, thread)?.copies ?? [])].slice(0, 5) });
  }

  /** Everything kept of the reply in a conversation, to put back if Gmail doesn't take the one saved over it. */
  row(mailbox: string, thread: string): Record<string, unknown> | undefined {
    return this.sql.exec("SELECT * FROM feed_saved WHERE mailbox = ? AND thread = ?", mailbox, thread).toArray()[0];
  }

  /** Gmail didn't take what was saved over `row` as `version`, so he still has that one. With `text`, its draft may say that by now. */
  restore(row: Record<string, unknown>, version: number, text?: string): void {
    const mailbox = String(row.mailbox), thread = String(row.thread);
    const { copies = [], version: now } = this.find(mailbox, thread) ?? {};
    if (now !== version) return;
    const names = Object.keys(row);
    const kept = { ...row, ...(text === undefined ? {} : { copies: JSON.stringify([...copies.slice(1), text]) }) } as Record<string, string | number | null>;
    this.sql.exec(`INSERT OR REPLACE INTO feed_saved (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, ...names.map((name) => kept[name]));
  }

  /** Gmail answered that save with the draft it's in, or didn't take it. */
  saved(mailbox: string, thread: string, version: number, draft?: string, text?: string): void {
    this.sql.exec("UPDATE feed_saved SET state = ?, draft = COALESCE(?, draft), copies = COALESCE(?, copies) WHERE mailbox = ? AND thread = ? AND version = ?",
      draft ? "saved" : "failed", draft ?? null, draft && text !== undefined ? JSON.stringify([text]) : null, mailbox, thread, version);
  }

  /** What a fresh read of the conversation says of his drafts in it: one he wrote or changed in Gmail is only pointed to, and one that's gone is forgotten. */
  seen(mailbox: string, thread: string, seen: (UnsentDraft | string)[], since: number): void {
    const over = this.over(mailbox, thread);
    const row = this.find(mailbox, thread);
    const all = seen.map((one) => typeof one === "string" ? one : one.text);
    const message = seen.length === 1 && typeof seen[0] !== "string" ? seen[0].id : undefined;
    const revision = row?.state === "native" ? row.revision : this.messageIn(row?.draft);
    const revised = message && (row?.state === "native" || row?.state === "saved") && message !== revision;
    const drafts = all.filter((copy, index) => {
      const current = seen[index];
      return typeof current === "string" || !over.some((one) => this.messageIn(one.draft) === current.id && isOver(one, undefined, copy));
    });
    for (const one of over) if (one.at < since - LISTED_MS && !all.some((copy) => isOver(one, undefined, copy))) this.settled(one.id);
    if (row && (row.state === "saving" || (row.version > since - LISTED_MS && !revised))) return;
    if (!drafts.length) return row?.state === "failed" && row.version > since - LOST_MS ? undefined : this.gone(mailbox, thread);
    const known = (copy: string) => row!.copies.some((text) => unchanged(copy, text));
    if (!row || revised || (row.copies.length && !(row.state === "native" ? drafts.every(known) : drafts.some(known)))) {
      const replaced = row && (row.state !== "native" || row.replaced);
      const version = this.put(mailbox, thread, { text: "", composer: replaced ? "" : undefined, state: "native", copies: drafts });
      if (message) {
        this.native.set(`${mailbox}:${thread}`, { version, message });
        if (this.native.size > 500) this.native.delete(this.native.keys().next().value!);
      } else this.native.delete(`${mailbox}:${thread}`);
    }
  }

  /** He is throwing this draft away. Home can't send it from here on; call the answer with whether it went. A message that is on its way (`sending`) goes on without the draft. */
  discarding(mailbox: string, draft: string, sending: (key: string) => boolean): (went: boolean, text?: string) => { thread: string; key?: string } | undefined {
    const row = this.sql.exec("SELECT thread, version, state, composer FROM feed_saved WHERE mailbox = ? AND draft = ?", mailbox, draft).toArray()[0];
    if (!row) return (went, text) => {
      if (went) this.finish(mailbox, "", { draft, copies: text === undefined ? [] : [text] }, "discarded");
      return went ? { thread: "" } : undefined;
    };
    const its = [mailbox, String(row.thread), Number(row.version)] as const;
    this.sql.exec("UPDATE feed_saved SET state = 'saving', since = ? WHERE mailbox = ? AND thread = ? AND version = ?", this.now(), ...its);
    return (went) => {
      if (went) {
        const saved = this.find(mailbox, its[1]);
        this.gone(...its);
        if (saved?.version === its[2] && !sending(saved.composer ?? "")) this.finish(mailbox, its[1], saved, "discarded");
      } else this.sql.exec("UPDATE feed_saved SET state = ? WHERE mailbox = ? AND thread = ? AND version = ?", String(row.state), ...its);
      return went ? { thread: its[1], ...(row.composer ? { key: String(row.composer) } : {}) } : undefined;
    };
  }

  /** The conversation has no unsent reply any more, or none of this `version`. */
  gone(mailbox: string, thread: string, version?: number): void {
    this.sql.exec("DELETE FROM feed_saved WHERE mailbox = ? AND thread = ? AND version = COALESCE(?, version)", mailbox, thread, version ?? null);
    const key = `${mailbox}:${thread}`;
    if (version === undefined || this.native.get(key)?.version === version) this.native.delete(key);
  }

  /**
   * This saved reply is over: `mail` went, which was this one or took its place. Nothing shows it from here on, whatever
   * Gmail still has. A draft written in Gmail itself is never retired by its words alone.
   */
  end(mailbox: string, thread: string, row: SavedReply, mail: Pick<MailCompose, "text"> & { to?: string[] }): void {
    this.gone(mailbox, thread, row.version);
    if (!row.copies.length || row.state === "native") return;
    this.finish(mailbox, thread, row, unchanged(row.copies[0], mail.text) ? "sent" : "refused");
  }

  /** A message went that nothing here was kept of, and its Gmail draft with it. */
  went(mailbox: string, { thread = "", key, text }: Pick<MailCompose, "thread" | "key" | "text">, draft: string): void {
    this.finish(mailbox, thread, { draft, composer: key, copies: [text] }, "sent");
    this.deleted(draft);
  }

  /** Remembers a reply that is over. One he discarded is gone from Gmail already. */
  private finish(mailbox: string, thread: string, { draft, composer, to, copies }: Pick<SavedReply, "draft" | "composer" | "to" | "copies">, why: Why): void {
    this.sql.exec("DELETE FROM feed_over WHERE at < ?", this.now() - OVER_MS);
    this.sql.exec("INSERT INTO feed_over (mailbox, thread, draft, composer, person, copies, refused, live, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      mailbox, thread, draft ?? null, composer || null, to ?? null, JSON.stringify(copies), WHY.indexOf(why), why === "discarded" ? 0 : 1, this.now());
  }

  /** The replies that are over and whose Gmail draft may still be there, in one conversation or the whole mailbox. */
  over(mailbox: string, thread?: string): OverReply[] {
    return this.sql.exec("SELECT id, thread, draft, person, copies, refused, at FROM feed_over WHERE mailbox = ? AND thread = COALESCE(?, thread) AND live = 1", mailbox, thread ?? null).toArray().map((row) => ({
      id: Number(row.id), thread: String(row.thread), copies: JSON.parse(String(row.copies)) as string[], refused: Number(row.refused) === 1, at: Number(row.at),
      ...(row.draft == null ? {} : { draft: String(row.draft) }), ...(row.person == null ? {} : { to: String(row.person) }) }));
  }

  /** Its Gmail draft is gone, says something else by now (`changed`), or has files Home never showed him (`filed`): then it's his again. */
  settled(id: number, how: "gone" | "changed" | "filed" = "gone"): void {
    if (how === "filed") this.sql.exec("DELETE FROM feed_over WHERE id = ?", id);
    else this.sql.exec(`UPDATE feed_over SET live = 0${how === "changed" ? ", draft = NULL" : ""} WHERE id = ?`, id);
  }

  /** This draft is no longer in Gmail. */
  deleted(draft: string): void {
    this.sql.exec("UPDATE feed_over SET live = 0 WHERE draft = ?", draft);
  }

  threadsUsing(draft: string): string[] {
    return this.sql.exec("SELECT thread FROM feed_saved WHERE draft = ?", draft).toArray().map((row) => String(row.thread));
  }

  /** The conversation whose saved reply is in this draft. */
  threadOf(mailbox: string, draft: string): string | undefined {
    const row = this.sql.exec("SELECT thread FROM feed_saved WHERE mailbox = ? AND draft = ?", mailbox, draft).toArray()[0];
    return row && String(row.thread);
  }

  discarded(mailbox: string, draft: string, opened: string): boolean {
    return this.messageIn(draft) === opened && !this.threadOf(mailbox, draft) &&
      this.sql.exec("SELECT 1 FROM feed_over WHERE mailbox = ? AND draft = ? AND refused = ? LIMIT 1", mailbox, draft, WHY.indexOf("discarded")).toArray().length > 0;
  }

  /** Whether this draft, or the reply this message in Mail was saved as, is over, and he has saved nothing in it since. */
  ended(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM feed_over WHERE (draft = ? OR composer = ?) AND NOT EXISTS (SELECT 1 FROM feed_saved WHERE draft = ? OR composer = ?) LIMIT 1", id, id, id, id).toArray().length > 0;
  }

  /** Why a window that hasn't heard can't send or save this message: it is one that is over, word for word. */
  overAs(mailbox: string, mail: Pick<MailCompose, "key" | "text" | "thread" | "draft" | "forward">): Why | undefined {
    if (mail.forward || (mail.thread && this.find(mailbox, mail.thread)?.composer === mail.key)) return undefined;
    const row = this.sql.exec("SELECT copies, refused FROM feed_over WHERE mailbox = ? AND (draft = ? OR composer = ?) ORDER BY id DESC", mailbox, mail.draft ?? null, mail.key).toArray()
      .find((one) => (JSON.parse(String(one.copies)) as string[]).some((text) => unchanged(mail.text, text)));
    return row && WHY[Number(row.refused)];
  }

  /** Home sent this version for `item` and nobody said whether it went. */
  tried(mailbox: string, thread: string, version: number, item: string, original?: SavedReply): void {
    if (original?.draft && original.tracked) {
      this.attempts.set(item, { version, draft: original.draft, revision: original.tracked });
      if (this.attempts.size > 500) this.attempts.delete(this.attempts.keys().next().value!);
    }
    this.sql.exec("UPDATE feed_saved SET tried = ? WHERE mailbox = ? AND thread = ? AND version = ?", item, mailbox, thread, version);
  }

  wasTried(item: string, row?: SavedReply): boolean {
    const original = this.attempts.get(item);
    return !!original && row?.tried === item && row.version === original.version && row.draft === original.draft && row.tracked === original.revision;
  }

  /** It's settled whether that one went. */
  sure(item: string): void {
    this.attempts.delete(item);
    this.sql.exec("UPDATE feed_saved SET tried = NULL WHERE tried = ?", item);
  }

  /** A mailbox was removed, or Gmail altogether. */
  drop(mailbox?: string): void {
    this.attempts.clear();
    for (const key of this.native.keys()) if (!mailbox || key.startsWith(`${mailbox}:`)) this.native.delete(key);
    for (const table of ["feed_saved", "feed_over"]) {
      if (mailbox) this.sql.exec(`DELETE FROM ${table} WHERE mailbox = ?`, mailbox);
      else this.sql.exec(`DELETE FROM ${table}`);
    }
    if (!mailbox) this.sql.exec("DELETE FROM feed_made");
  }

  private put(mailbox: string, thread: string, reply: { text: string; to?: string; draft?: string; composer?: string; state: SavedReply["state"]; copies: string[] }): number {
    const now = this.now(), before = this.find(mailbox, thread);
    const version = Math.max(now, (before?.version ?? 0) + 1);
    this.sql.exec("INSERT OR REPLACE INTO feed_saved (mailbox, thread, version, text, person, draft, composer, state, since, tried, copies) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      mailbox, thread, version, reply.text, reply.to ?? null, reply.draft ?? null, reply.composer ?? null, reply.state, now, before?.tried ?? null, JSON.stringify(reply.copies));
    return version;
  }
}
